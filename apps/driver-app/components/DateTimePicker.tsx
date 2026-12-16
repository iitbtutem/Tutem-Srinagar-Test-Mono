import { forwardRef, useImperativeHandle, useState } from 'react';
import { Keyboard, Modal, Platform, Pressable, View } from 'react-native';
import DateTimePicker from '@react-native-community/datetimepicker';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Text, Button, cn } from '@tutem/ui';
import { Feather } from '@expo/vector-icons';

type CustomDatePickerProps = {
  placeholder?: string;
  date: Date | null;
  setDate: (date: Date) => void;
  disabled?: boolean;
  minimumDate?: Date;
  maximumDate?: Date;
};

export type CustomDatePickerHandle = {
  open: () => void;
};

const CustomDatePicker = forwardRef<CustomDatePickerHandle, CustomDatePickerProps>(
  (
    { placeholder = 'Choose Date', date, setDate, disabled = false, minimumDate, maximumDate },
    ref
  ) => {
    const [show, setShow] = useState(false);
    const [draftDate, setDraftDate] = useState(new Date());

    const open = () => {
      if (disabled) return;
      Keyboard.dismiss();
      // Start from the saved DOB, or the closest permitted date for an empty field.
      let initialDate = date && !Number.isNaN(date.getTime()) ? date : new Date();
      if (minimumDate && initialDate < minimumDate) initialDate = minimumDate;
      if (maximumDate && initialDate > maximumDate) initialDate = maximumDate;
      setDraftDate(new Date(initialDate.getTime()));
      setShow(true);
    };

    const close = () => setShow(false);

    useImperativeHandle(ref, () => ({ open }));

    return (
      <>
        <Button
          disabled={disabled}
          onPress={open}
          accessibilityLabel={placeholder}
          className="h-12 justify-start bg-muted-foreground/10 dark:bg-input/80">
          <Feather name="calendar" size={18} color="gray" />
          <Text
            className={cn('pl-1 text-sm font-medium text-muted-foreground/50', {
              'text-primary': !!date,
            })}>
            {date?.toLocaleDateString() ?? placeholder}
          </Text>
        </Button>
        {show && Platform.OS === 'ios' && (
          <Modal transparent animationType="slide" onRequestClose={close}>
            <View className="flex-1 justify-end">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Cancel date selection"
                onPress={close}
                className="absolute inset-0 bg-black/40"
              />
              <SafeAreaView
                edges={['bottom']}
                accessibilityViewIsModal
                className="rounded-t-3xl bg-background">
                <View className="flex-row items-center justify-between border-b border-border px-4 py-2">
                  <Button variant="ghost" onPress={close}>
                    <Text>Cancel</Text>
                  </Button>
                  <Text className="text-base font-semibold">{placeholder}</Text>
                  <Button
                    variant="ghost"
                    onPress={() => {
                      close();
                      setDate(draftDate);
                    }}>
                    <Text className="font-semibold text-primary">Done</Text>
                  </Button>
                </View>
                <DateTimePicker
                  mode="date"
                  display="spinner"
                  value={draftDate}
                  minimumDate={minimumDate}
                  maximumDate={maximumDate}
                  // The app's sheet stays light in both system appearance modes.
                  themeVariant="light"
                  textColor="#0a0a0a"
                  style={{ height: 216, width: '100%' }}
                  onChange={(_event, selectedDate) => {
                    if (selectedDate) setDraftDate(selectedDate);
                  }}
                />
              </SafeAreaView>
            </View>
          </Modal>
        )}
        {show && Platform.OS !== 'ios' && (
          <DateTimePicker
            mode="date"
            value={draftDate}
            minimumDate={minimumDate}
            maximumDate={maximumDate}
            onChange={(event, selectedDate) => {
              close();
              if (event.type === 'set' && selectedDate) setDate(selectedDate);
            }}
          />
        )}
      </>
    );
  }
);

CustomDatePicker.displayName = 'CustomDatePicker';

export default CustomDatePicker;
